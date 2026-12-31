import { useRef } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { AiActionIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { InlineEdit } from "@/components/inline-edit";
import { useChatThreadScopeKey } from "@/features/chat/hooks/use-chat-thread-scope-key";
import { useRenameChatThread } from "@/features/chat/hooks/use-rename-chat-thread";
import { useSuggestChatThreadTitle } from "@/features/chat/hooks/use-suggest-chat-thread-title";
import { useChatRenameCommandStore } from "@/features/chat/lib/chat-rename-command-store";
import { useInlineRename } from "@/hooks/use-inline-rename";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";

type ChatTitleSuggestButtonProps = {
  usedAnonymization: boolean;
  hasSentMessages: boolean;
  isPending: boolean;
  /**
   * Fires on `click`, so keyboard activation works too. `onMouseDown` calls
   * `preventDefault()` (without triggering) so the button also works inside
   * `InlineEdit`'s `action` slot, where a pointer press's focus steal would
   * otherwise blur-commit the editor before the suggestion could land; the
   * prevented press still emits the `click`.
   */
  onTrigger: () => void;
  className?: string | undefined;
};

export const useChatTitleSuggestion = ({
  hasSentMessages,
  usedAnonymization,
  isPending,
}: Pick<
  ChatTitleSuggestButtonProps,
  "hasSentMessages" | "usedAnonymization" | "isPending"
>) => {
  const t = useTranslations();

  let label = t("chat.suggestTitle");
  if (!hasSentMessages) {
    label = t("chat.renameUnavailableEmptyThread");
  }
  if (usedAnonymization) {
    label = t("chat.suggestTitleUnavailableAnonymized");
  }
  if (isPending) {
    label = t("chat.suggestingTitle");
  }

  return {
    label,
    disabled: usedAnonymization || !hasSentMessages || isPending,
  };
};

/**
 * The magic-wand "suggest a title" trigger, shared by every rename surface
 * (rename editors, the inspector tab header, chat history rows) so the
 * icon, pending spinner, and disabled explanations stay identical.
 */
export const ChatTitleSuggestButton = ({
  usedAnonymization,
  hasSentMessages,
  isPending,
  onTrigger,
  className,
}: ChatTitleSuggestButtonProps) => {
  const t = useTranslations();
  const { label, disabled } = useChatTitleSuggestion({
    hasSentMessages,
    usedAnonymization,
    isPending,
  });
  return (
    <Button
      aria-label={label}
      className={cn("shrink-0", className)}
      disabled={disabled}
      disabledReason={label}
      onClick={onTrigger}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      size="icon-xs"
      tooltip={label}
      type="button"
      variant="muted"
    >
      {isPending ? (
        <Loader className="size-3.5" label={t("common.loading")} size="sm" />
      ) : (
        <AiActionIcon aria-hidden="true" className="size-3.5" />
      )}
    </Button>
  );
};

type ChatTitleRenameViewProps = {
  /** Committed title with the localized "New chat" fallback applied. */
  displayTitle: string;
  isSuggesting: boolean;
  /** Opens the inline editor seeded with the committed title. */
  startEditing: () => void;
  /** Opens the inline editor and requests one suggestion into the draft. */
  startEditingWithSuggestion: () => void;
};

type ChatTitleRenameProps = {
  threadRef: ChatThreadRef;
  /**
   * Committed title resolved by the surface ("" while it is still the
   * placeholder). The surface supplies it because each already has the
   * cheapest source at hand (grouped-threads cache, list row, primed query).
   */
  title: string;
  /** Whether any persisted turn in this thread used anonymization. */
  usedAnonymization: boolean;
  /** Whether a message of the thread was sent; gates the wand. */
  hasSentMessages: boolean;
  /**
   * Whether this instance consumes `/rename-chat` requests from the command
   * store. Exactly one mounted instance per thread may own the command (the
   * breadcrumb on the chat route, the title slot on the file-chat overlay);
   * list rows and other secondary mounts must pass false so they cannot
   * race the owner for the same request.
   */
  ownsRenameCommand: boolean;
  /**
   * Surface-specific view-mode content. Defaults to the click-to-edit title
   * button the breadcrumb established. The chat history page substitutes its
   * navigation row and triggers editing from its own wand.
   */
  /** Keep a custom row around the editor when switching out of view mode. */
  renderEdit?: ((editor: React.JSX.Element) => React.JSX.Element) | undefined;
  renderView?:
    ((view: ChatTitleRenameViewProps) => React.JSX.Element) | undefined;
  inputClassName?: string | undefined;
  /** Class for the `InlineEdit` wrapper (e.g. to fill a list row). */
  editClassName?: string | undefined;
  editDescription?: React.ReactNode;
};

/**
 * The one rename-with-suggestion affordance for chat threads: a view-mode
 * trigger, the `InlineEdit` editor with the suggest wand in its action
 * slot, the rename mutation, and the `/rename-chat` command subscription.
 * Every surface that renames a conversation mounts this component, so the
 * behaviour (stale-draft guard, wand gating, commit semantics) cannot
 * diverge between them.
 */
export const ChatTitleRename = ({
  threadRef,
  ...props
}: ChatTitleRenameProps) => {
  const scopeKey = useChatThreadScopeKey(threadRef);
  return (
    <ChatTitleRenameSession key={scopeKey} threadRef={threadRef} {...props} />
  );
};

const ChatTitleRenameSession = ({
  threadRef,
  title,
  usedAnonymization,
  hasSentMessages,
  ownsRenameCommand,
  renderEdit,
  renderView,
  inputClassName,
  editClassName,
  editDescription,
}: ChatTitleRenameProps) => {
  const t = useTranslations();
  const rename = useRenameChatThread(threadRef);
  const { suggest, isPending: isSuggesting } =
    useSuggestChatThreadTitle(threadRef);
  const inlineRename = useInlineRename({
    initial: title,
    onCommit: (value) => {
      rename.mutate(value);
    },
  });

  // Mirrors of the edit session, maintained at the event handlers below (the
  // only entry and exit points), so the async suggestion callback can tell
  // whether the user typed, cancelled, or committed while the request was in
  // flight without reading stale closure state.
  const draftRef = useRef<string | null>(null);
  const sessionRef = useRef(0);

  // `useLatestCallback` on the view-facing triggers: they mutate the session
  // mirrors (refs), which must only happen from events, and the stable
  // wrapper is what lets `renderView` receive them during render.
  const startEditing = useLatestCallback(() => {
    sessionRef.current += 1;
    draftRef.current = title;
    inlineRename.startEditing();
  });

  const suggestIntoDraft = async () => {
    const session = sessionRef.current;
    const baseline = draftRef.current;
    const suggestion = await suggest();
    if (suggestion === null) {
      return;
    }
    // Stale-draft guard (same rule as `ChatPromptImproveButton`): apply only
    // when the editor is still in the same edit session and the user has not
    // typed since the request started; otherwise drop the suggestion rather
    // than clobber their input.
    if (sessionRef.current !== session || draftRef.current !== baseline) {
      return;
    }
    draftRef.current = suggestion;
    inlineRename.setDraft(suggestion);
  };

  const startEditingWithSuggestion = useLatestCallback(() => {
    startEditing();
    // The wand's disabled states, re-checked here because this trigger is
    // also reachable through `/rename-chat`: an anonymized thread refuses
    // suggestions (server-enforced with a 403), and a message-less thread
    // has nothing to summarize. Open the plain editor instead of firing a
    // doomed request; the disabled wand inside it explains why.
    if (usedAnonymization || !hasSentMessages) {
      return;
    }
    detached(suggestIntoDraft(), "chat-title-rename.suggest-into-draft");
  });

  // `/rename-chat` handoff: a composer records the request in the command
  // store; the mounted rename owner for that thread consumes it. A request
  // carrying a title (`/rename-chat <title>`) commits directly through the
  // rename mutation; a bare one opens the editor with a suggestion.
  const consumeRenameRequest = useLatestCallback(() => {
    const store = useChatRenameCommandStore.getState();
    const pending = store.pendingRename;
    if (pending?.threadId !== threadRef.threadId) {
      return;
    }
    store.clearRenameRequest();
    if (pending.title !== null) {
      rename.mutate(pending.title);
      return;
    }
    startEditingWithSuggestion();
  });
  useMountEffect(() => {
    if (!ownsRenameCommand) {
      return undefined;
    }
    consumeRenameRequest();
    return useChatRenameCommandStore.subscribe(consumeRenameRequest);
  });

  if (inlineRename.state.mode === "edit") {
    const editor = (
      <span
        className={cn(
          "flex max-w-full min-w-0 flex-col",
          editDescription !== undefined ? editClassName : "py-0.5",
        )}
      >
        <InlineEdit
          inputAriaLabel={t("common.name")}
          action={
            <ChatTitleSuggestButton
              hasSentMessages={hasSentMessages}
              isPending={isSuggesting}
              onTrigger={() => {
                detached(
                  suggestIntoDraft(),
                  "chat-title-rename.suggest-into-draft",
                );
              }}
              usedAnonymization={usedAnonymization}
            />
          }
          className={cn(
            editDescription !== undefined ? undefined : editClassName,
          )}
          inputClassName={inputClassName}
          onCancel={() => {
            sessionRef.current += 1;
            draftRef.current = null;
            inlineRename.cancel();
          }}
          onChange={(value) => {
            draftRef.current = value;
            inlineRename.setDraft(value);
          }}
          onCommit={() => {
            sessionRef.current += 1;
            draftRef.current = null;
            detached(inlineRename.commit(), "chat-title-rename.commit");
          }}
          value={inlineRename.state.draft}
        />
        {editDescription}
      </span>
    );
    return renderEdit ? renderEdit(editor) : editor;
  }

  const displayTitle = title.length > 0 ? title : t("chat.newChat");
  const view: ChatTitleRenameViewProps = {
    displayTitle,
    isSuggesting,
    startEditing,
    startEditingWithSuggestion,
  };

  if (renderView) {
    return renderView(view);
  }

  return (
    // The pill's end padding shows only on hover: the switcher's arrow stands on
    // it, and on touch it would take the arrow's taps.
    <Button
      className="group/plain -me-1 flex min-w-6 md:-ms-1 pointer-coarse:me-0"
      onClick={startEditing}
      tooltip={t("chat.renameThread")}
      variant="plain"
    >
      <span className="group-hover/plain:bg-accent group-hover/plain:text-accent-foreground flex min-w-0 items-center rounded-sm px-1 py-0.5 pointer-coarse:pe-0">
        <TruncatedText
          className="whitespace-pre"
          render={<BidiText as="span" />}
        >
          {displayTitle}
        </TruncatedText>
      </span>
    </Button>
  );
};
