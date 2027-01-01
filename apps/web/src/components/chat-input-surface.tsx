import { useRef } from "react";

import { type DraftNotice, useDraftNotice } from "@/features/chat/draft-notice";

import "./chat-editor.css";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { CHAT_MEMBER_SEND_ACTION } from "@stll/api-contract/chat-send-intent";
import { ComposerFrame } from "@stll/ui/composer-frame";
import { useExternalSyncEffect, useLayoutSyncEffect } from "@stll/ui/effects";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useChatComposerWiring } from "@/components/chat-editor-provider";
import type {
  ChatEditorController,
  ChatSend,
} from "@/components/chat-editor-provider";
import {
  shouldRouteDocumentFilePaste,
  shouldStopTurnOnComposerEscape,
} from "@/components/chat-input-surface.logic";
import { ChatComposerActionButton } from "@/components/chat/chat-composer-action-button";
import {
  ChatComposerDictation,
  dictationOwnerKey,
} from "@/components/chat/chat-composer-dictation";
import { ChatComposerSendWhileWorkingButton } from "@/components/chat/chat-composer-send-while-working-button";
import { ChatDraftAttachmentChips } from "@/components/chat/chat-draft-attachment-chips";
import type { ComposerModelsMenuProps } from "@/components/chat/chat-model-options-menu";
import { ChatPromptImproveButton } from "@/components/chat/chat-prompt-improve-button";
import { ChatSendGateNotice } from "@/components/chat/chat-send-gate";
import type { ChatSendGate } from "@/components/chat/chat-send-gate";
import {
  type ComposerContextMenuProps,
  ComposerPlusMenu,
} from "@/components/chat/composer-plus-menu";
import { COMPOSER_IMPROVE_SEAT_CLASS } from "@/components/chat/composer-row.pending";
import { PromptEditorContent } from "@/components/prompt-editor";
import { ReferenceRenderScope } from "@/components/references/reference-chip";
import { RenderStormRegion } from "@/components/render-storm-canary";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { keepKeyPressLocal } from "@/lib/hotkeys";
import type { ComposerSkillChatContext } from "@/lib/prompts/chat-skill-availability.logic";
import type { ReservedChatCommandContext } from "@/lib/reserved-chat-commands";

type ChatInputSurfaceProps = {
  draftNotice?: DraftNotice | undefined;
  autoFocus?: boolean;
  className?: string;
  controller: ChatEditorController;
  disabled?: boolean;
  /** Whether a turn can start where this chat runs next. */
  sendGate: ChatSendGate;
  /** Register this as the canonical main-chat guide surface. Shared and
   * nested chat composers leave this off so tours cannot target duplicates. */
  guideAnchorsEnabled?: boolean;
  /**
   * Editor stature (`ComposerFrame`'s). `compact` (default) is the follow-up
   * bar: one line beside its controls, then text over a control row once the
   * draft needs a second line. `large` is the standalone new-chat hero box,
   * text over a control row from the start, ~3 text lines tall while empty.
   */
  variant?: "compact" | "large";
  onSubmit: ChatSend;
  onFocusChange?: ((focused: boolean) => void) | undefined;
  /**
   * When set, the surface renders an in-line stop button while
   * generating instead of the send affordance, replacing the need
   * for a separate Stop button next to the input.
   */
  isGenerating?: boolean;
  onStop?: () => void;
  /**
   * The member's queue action (Cmd/Ctrl+Enter): it holds the draft until
   * the turn ends, where a plain send would steer it. Omit on surfaces whose
   * plain send always queues behind a turn.
   */
  onQueue?: ChatSend | undefined;
  /** A plain send would steer the running turn rather than wait for its
   * end; the send shown while a turn runs says which. */
  sendSteers?: boolean | undefined;
  /** See `ChatComposerActionButton`'s `stopping`. */
  stopping?: boolean;
  /**
   * Whether this surface will send the next request anonymized, driving
   * the box's blue-ring "shield active" treatment. The surface feeds this
   * from the shared per-thread send-mode store — the same source the dock's
   * shield and the send path read — so the ring can never contradict what
   * gets sent. (The shield toggle itself lives in the dock, not here.)
   */
  anonymized?: boolean;
  /**
   * The slim status row rendered below the bordered box, mounted as one
   * organism (`ChatComposerDock`) so the surface can never hand-assemble
   * — or forget — a control. Omit on surfaces with no status row.
   */
  dock?: ReactNode;
  /**
   * The (+) menu's leading "New chat" row: the same action the dock's
   * new-chat button carries. `null` hides the row (nothing to leave yet).
   */
  onNewThread?: (() => void) | null | undefined;
  /**
   * The (+) menu's Models submenu, with where the thread's turns run.
   * Required, so a composer cannot drop the Run on choice by leaving a prop
   * out; `null` only on a surface that pins the model.
   */
  models: ComposerModelsMenuProps | null;
  /**
   * When provided, the (+) menu gains a Skills submenu, wired to this
   * surface's own editor. Omit on surfaces without skill insertion
   * (e.g. `activeOrganizationId` is unavailable).
   */
  skillsOrganizationId?: string | undefined;
  /**
   * The chat this composer sends in, so the Skills submenu shows a skill
   * this chat cannot run disabled, with what it lacks. Omitted, the submenu
   * answers for the widest chat.
   */
  skillChat?: ComposerSkillChatContext | undefined;
  /**
   * Reserved-command availability for this composer's slash menu. Required:
   * every chat composer must declare its context so command availability is
   * decided centrally (`getReservedChatCommands`), never per surface.
   */
  reservedCommands: ReservedChatCommandContext;
  /**
   * When provided, the (+) menu gains a Context submenu (mention a matter
   * or one of its files), wired to this surface's own editor. Omit on
   * surfaces without mention insertion.
   */
  context?: Omit<ComposerContextMenuProps, "editor"> | undefined;
  /**
   * When provided, the (+) menu gains an MCP Servers submenu. Omit on
   * surfaces that don't navigate to the tools catalogue.
   */
  mcpOrganizationId?: string | undefined;
};

type ChatComposerDisabledReasonsOptions = {
  inputDisabled: boolean;
  isBlank: boolean;
  submitDisabled: boolean;
  sendGate: ChatSendGate;
  t: (
    key:
      | "chat.composer.waitForChat"
      | "chat.sendPromptEmpty"
      | "chat.improvePromptEmpty",
  ) => string;
};

const chatComposerDisabledReasons = ({
  inputDisabled,
  isBlank,
  sendGate,
  submitDisabled,
  t,
}: ChatComposerDisabledReasonsOptions) => {
  let improveReason: string | undefined;
  if (inputDisabled) {
    improveReason = t("chat.composer.waitForChat");
  } else if (isBlank) {
    improveReason = t("chat.improvePromptEmpty");
  }
  if (sendGate.blockReason !== undefined) {
    return {
      sendDisabledReason: sendGate.blockReason,
      improvePromptDisabledReason: improveReason,
    };
  }
  if (submitDisabled) {
    return {
      sendDisabledReason: t("chat.composer.waitForChat"),
      improvePromptDisabledReason: improveReason,
    };
  }
  return {
    sendDisabledReason: t("chat.sendPromptEmpty"),
    improvePromptDisabledReason: improveReason,
  };
};

export const ChatInputSurface = ({
  autoFocus,
  className,
  controller,
  disabled,
  sendGate,
  guideAnchorsEnabled = false,
  variant = "compact",
  onSubmit,
  onFocusChange,
  isGenerating = false,
  onStop,
  onQueue,
  sendSteers = false,
  stopping = false,
  draftNotice,
  anonymized = false,
  dock,
  onNewThread,
  models,
  skillsOrganizationId,
  skillChat,
  reservedCommands,
  context,
  mcpOrganizationId,
}: ChatInputSurfaceProps) => {
  const t = useTranslations();
  const rootRef = useRef<HTMLDivElement>(null);
  const {
    attachments,
    canSubmit,
    editor,
    expandPastedText,
    focus,
    handleDragOver,
    handleDrop,
    handlePaste,
    isEmpty,
    openFilePicker,
    placeholder,
    removeFile,
  } = controller;
  const inputDisabled = Boolean(disabled);
  // Submitting stays enabled while the assistant streams: a send
  // during a turn is queued by `useChatSession` and dispatched once
  // the response finishes, so overlapping requests can't happen.
  const submitDisabled = inputDisabled || sendGate.availability !== "available";
  const canSend = !submitDisabled && canSubmit;

  // A failed send has already restored the draft (see `submit` in
  // chat-editor-provider), so the only thing missing is a user-visible
  // signal. Route it through analytics AND a toast: swallowing the
  // failure into telemetry alone leaves the send silently lost.
  const handleSubmitError = (error: unknown): void => {
    getAnalytics().captureError(error, {
      fingerprintKey: "ChatInputSurface:failure",
      scope: { type: "handler", handlerId: "ChatInputSurface:failure" },
    });
    notifyUserError(error, t("common.somethingWentWrong"));
  };

  const { submitDraft } = useChatComposerWiring({
    controller,
    inputDisabled,
    onSubmit,
    onQueue,
    onSubmitError: handleSubmitError,
    submitDisabled,
  });

  // In the commit that mounts the composer, before the browser can hand a
  // key to anything: a new chat's first send replaces the new-chat composer
  // with the chat page's own while the member may still be typing.
  useLayoutSyncEffect(() => {
    if (!autoFocus) {
      return;
    }

    focus();
  }, [autoFocus, focus]);

  useExternalSyncEffect(() => {
    if (inputDisabled) {
      return undefined;
    }
    const abortController = new AbortController();
    document.addEventListener(
      "paste",
      (event) => {
        if (shouldRouteDocumentFilePaste(event, rootRef.current)) {
          handlePaste(event);
        }
      },
      { signal: abortController.signal },
    );
    return () => {
      abortController.abort();
    };
  }, [handlePaste, inputDisabled]);

  const handleEditorKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    keepKeyPressLocal(event);
    if (
      shouldStopTurnOnComposerEscape({
        key: event.key,
        repeat: event.repeat,
        defaultPrevented: event.defaultPrevented,
        isComposing: event.nativeEvent.isComposing,
        // The browser can clear isComposing before ProseMirror sees compositionend.
        editorComposing: editor?.view.composing ?? false,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        isGenerating,
        stopping,
        hasOnStop: onStop !== undefined,
      })
    ) {
      event.preventDefault();
      onStop?.();
    }
  };

  const handleFocus = () => {
    onFocusChange?.(true);
  };

  const handleBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && rootRef.current?.contains(nextTarget)) {
      return;
    }

    onFocusChange?.(false);
  };

  const isBlank = isEmpty && attachments.length === 0;
  const sendDraft = () => {
    detached(
      submitDraft(CHAT_MEMBER_SEND_ACTION.send),
      "chat-input-surface.submit-draft",
    );
  };
  const { sendDisabledReason, improvePromptDisabledReason } =
    chatComposerDisabledReasons({
      inputDisabled,
      isBlank,
      sendGate,
      submitDisabled,
      t,
    });
  // Default focus border (gray) only when not in anonymized mode: the gray
  // border on top of the blue ring read as a double ring on click.
  const notice = useDraftNotice(draftNotice, editor);
  let ring: "anonymized" | "focus" | "none" = "none";
  if (anonymized) {
    ring = "anonymized";
  } else if (!inputDisabled) {
    ring = "focus";
  }
  const stature =
    variant === "compact"
      ? ({ stature: "compact", empty: isEmpty } as const)
      : ({ stature: "large" } as const);

  return (
    // Outer wrapper carries caller positioning (`className`) and the slim
    // status row; the frame keeps the border and the drag/paste/focus
    // handlers so the row sits outside the border but still inside scope.
    <RenderStormRegion name="chat-composer">
      <div
        data-chat-composer={isEmpty ? "blank" : "draft"}
        className={cn("flex flex-col", className)}
      >
        <ChatSendGateNotice sendGate={sendGate} />
        <div data-dictation-recovery="" />
        <ComposerFrame
          draftNotice={notice}
          {...guideAnchor(GUIDE_ANCHORS.chatComposer, guideAnchorsEnabled)}
          {...stature}
          attachments={
            <ChatDraftAttachmentChips
              files={attachments}
              onRemove={removeFile}
              onExpand={expandPastedText}
            />
          }
          leading={
            <ComposerPlusMenu
              guideAnchorsEnabled={guideAnchorsEnabled}
              context={
                context
                  ? {
                      activeOrganizationId: context.activeOrganizationId,
                      editor,
                      threadRef: context.threadRef,
                    }
                  : undefined
              }
              disabled={inputDisabled}
              mcp={
                mcpOrganizationId
                  ? { activeOrganizationId: mcpOrganizationId }
                  : undefined
              }
              models={models}
              onNewThread={onNewThread}
              onOpenFilePicker={openFilePicker}
              skills={
                skillsOrganizationId
                  ? {
                      activeOrganizationId: skillsOrganizationId,
                      chat: skillChat,
                      editor,
                      reservedCommands,
                    }
                  : undefined
              }
            />
          }
          onBlurCapture={handleBlur}
          onDragOver={inputDisabled ? undefined : handleDragOver}
          onDrop={inputDisabled ? undefined : handleDrop}
          onFocusCapture={handleFocus}
          onPaste={inputDisabled ? undefined : handlePaste}
          placeholder={
            isBlank ? (
              <TruncatedText aria-hidden="true" hint={false}>
                {placeholder}
              </TruncatedText>
            ) : undefined
          }
          ref={rootRef}
          ring={ring}
          text={
            <div
              className="chat-editor"
              onKeyDown={handleEditorKeyDown}
              role="presentation"
            >
              <ReferenceRenderScope
                workspaceId={
                  context?.threadRef.scope === "workspace"
                    ? context.threadRef.workspaceId
                    : undefined
                }
              >
                <PromptEditorContent
                  className={cn(inputDisabled && "pointer-events-none")}
                  editor={editor}
                />
              </ReferenceRenderScope>
            </div>
          }
          trailing={
            <>
              <span className={COMPOSER_IMPROVE_SEAT_CLASS}>
                <ChatPromptImproveButton
                  key={controller.threadKey}
                  anonymized={anonymized}
                  controller={controller}
                  disabled={inputDisabled || isBlank}
                  disabledReason={improvePromptDisabledReason}
                />
              </span>
              <ChatComposerSendWhileWorkingButton
                canSend={canSend}
                isBlank={isBlank}
                isGenerating={isGenerating}
                onSend={sendDraft}
                sendDisabledReason={sendDisabledReason}
                // Files and anonymized drafts are only ever a message of
                // their own, so they wait for the turn (`use-chat-session`).
                steers={sendSteers && attachments.length === 0 && !anonymized}
              />
              {/* The primary affordance morphs in place: the button itself
                  resolves send vs. stop from the state it is fed. The send
                  above joins it only while a turn runs. */}
              <ChatComposerDictation
                key={dictationOwnerKey(
                  context?.activeOrganizationId,
                  controller.threadKey,
                )}
                blank={isBlank}
                context={context}
                controller={controller}
                disabled={inputDisabled}
                guideAnchorsEnabled={guideAnchorsEnabled}
                isGenerating={isGenerating}
              >
                <ChatComposerActionButton
                  canSend={canSend}
                  disabledReason={sendDisabledReason}
                  guideAnchorsEnabled={guideAnchorsEnabled}
                  isGenerating={isGenerating}
                  onSend={sendDraft}
                  onStop={onStop}
                  stopping={stopping}
                />
              </ChatComposerDictation>
            </>
          }
        />
        {dock}
      </div>
    </RenderStormRegion>
  );
};
