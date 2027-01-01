import type { ReactNode } from "react";
import { useRef } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ComposerStatusRow } from "@stll/ui/composer";
import { NewChatIcon } from "@stll/ui/icons";
import { Popover, PopoverPanel } from "@stll/ui/popover";
import { cn } from "@stll/ui/utils";

import { ConversationScrollButton } from "@/components/ai-elements/conversation";
import { AnonymizationPreviewCard } from "@/components/chat/anonymization-preview";
import { BrowserExtensionChip } from "@/components/chat/browser-extension-chip";
import { BrowserSignInCard } from "@/components/chat/browser-sign-in-card";
import {
  CHAT_COMPOSER_DOCK_END_CLASS,
  CHAT_COMPOSER_DOCK_START_CLASS,
} from "@/components/chat/chat-composer-dock.pending";
import { ChatContextMeter } from "@/components/chat/chat-context-meter";
import { ChatMockModelBadge } from "@/components/chat/chat-mock-model-badge";
import {
  chatRunOnTarget,
  type ComposerModelsMenuProps,
} from "@/components/chat/chat-model-options-menu";
import { ChatComposerChips } from "@/components/chat/chat-model-selector";
import { setChatConsult } from "@/features/chat/chat-consult-store";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { ChatAnonymizedToggle } from "@/features/chat/components/chat-anonymized-toggle";
import { ChatWebSearchToggle } from "@/features/chat/components/chat-web-search-toggle";
import type { ValidatedChatContext } from "@/features/chat/queries";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import type { ScrollToEnd } from "@/hooks/use-stick-to-bottom";
import {
  useChatAnonymized,
  useSetChatAnonymized,
} from "@/lib/chat-anonymized-store";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";

/**
 * A question the surface asks before a new thread starts, anchored to the
 * new-chat button. Closing it (Escape, a click outside) calls `onCancel`.
 */
type ChatComposerNewThreadPrompt = {
  content: ReactNode;
  onCancel: () => void;
};

type ChatComposerDockCommonProps = {
  threadRef: ChatThreadRef;
  guideAnchorsEnabled?: boolean;
  /**
   * Model picker rendered beside the context meter, with where the thread's
   * turns run. Required, so a surface cannot drop the Run on choice by
   * leaving a prop out; `null` only where the surface pins the model or has
   * no thread to choose for yet.
   */
  models: ComposerModelsMenuProps | null;
  /**
   * Genuine per-surface leading context, rendered first in the start
   * cluster: the main-chat matter picker, or the file overlay's
   * current-file chip. Surfaces without matter/file scope omit it.
   */
  leadingContext?: ReactNode | undefined;
  /** A docked chat's transcript, which no `Conversation` scrolls. */
  scrollToEnd?: ScrollToEnd | undefined;
  /** Row positioning override, forwarded to `ComposerStatusRow`. */
  className?: string | undefined;
};

type ChatComposerDockProps = ChatComposerDockCommonProps &
  (
    | { status: "pending" }
    /** What the thread stores could not be read; the model chips say so. */
    | { status: "failed" }
    | {
        status: "ready";
        data: {
          webSearchAvailable: boolean;
          webSearchEnabled: boolean;
          context: ValidatedChatContext | null;
        };
        onNewThread: (() => void) | null;
        newThreadPrompt?: ChatComposerNewThreadPrompt | undefined;
        endExtras?: ReactNode | undefined;
      }
  );

type ChatComposerDockRenderState = {
  disabled: boolean;
  endExtras: ReactNode | undefined;
  models: ComposerModelsMenuProps | null;
  onNewThread: (() => void) | null;
  newThreadPrompt: ChatComposerNewThreadPrompt | undefined;
} & (
  | { status: "pending" | "failed" }
  | {
      status: "ready";
      data: {
        webSearchAvailable: boolean;
        webSearchEnabled: boolean;
        context: ValidatedChatContext | null;
      };
    }
);

const resolveChatComposerDockRenderState = (
  props: ChatComposerDockProps,
): ChatComposerDockRenderState => {
  switch (props.status) {
    case "pending":
    case "failed":
      return {
        disabled: props.status === "pending",
        endExtras: undefined,
        models: props.models,
        onNewThread: null,
        newThreadPrompt: undefined,
        status: props.status,
      };
    case "ready":
      return {
        data: props.data,
        disabled: false,
        endExtras: props.endExtras,
        models: props.models,
        onNewThread: props.onNewThread,
        newThreadPrompt: props.newThreadPrompt,
        status: "ready",
      };
    default: {
      props satisfies never;
      return panic("Unhandled chat composer dock status");
    }
  }
};

// The one organism that assembles a chat surface's status row. It
// derives the standard controls from the thread session itself and
// renders them through `ComposerStatusRow` in the canonical order
// (context -> globe -> shield -> extension -> extras -> new chat -> mock badge ->
// model -> meter), so every surface gets the full set by construction and cannot omit
// one.
//
// Anonymize source: the shield reads and writes the shared per-thread
// send-mode store keyed by `threadRef` — the same store each surface's
// `getSendMode` transport hook consults. Display and send are therefore
// provably one source, so the shield can never show a state the next
// request won't honour.
export const ChatComposerDock = (props: ChatComposerDockProps) => {
  const {
    className,
    guideAnchorsEnabled = false,
    leadingContext,
    scrollToEnd,
    threadRef,
  } = props;
  const renderState = resolveChatComposerDockRenderState(props);
  const { disabled, endExtras, models, newThreadPrompt, onNewThread } =
    renderState;
  // The switch governs stella's web tools on cloud turns. A coding agent on
  // the member's computer always has its own web search, so the switch would
  // say nothing true there.
  const runsOnComputer =
    models !== null && chatRunOnTarget(models.runTarget)?.kind === "local";
  // Until the place is read the switch keeps its room without showing: a chat
  // on the computer would take it away again.
  const placeUnread = models?.runTarget.type === "unread";
  const showWebSearch =
    !runsOnComputer &&
    (renderState.status === "pending" ||
      (renderState.status === "ready" && renderState.data.webSearchAvailable));
  const webSearchEnabled =
    renderState.status === "ready" && renderState.data.webSearchEnabled;
  const t = useTranslations();
  const anonymized = useChatAnonymized(threadRef);
  const setAnonymized = useSetChatAnonymized(threadRef);
  const newThreadAnchorRef = useRef<HTMLSpanElement>(null);
  return (
    <>
      {!disabled && <BrowserSignInCard />}
      <ComposerStatusRow
        // The row's empty middle carries the scroll-to-bottom action, so the
        // composer never grows a row for it and nothing floats over the chips.
        center={
          <>
            <span data-dictation-clock="" />
            <ConversationScrollButton scrollToEnd={scrollToEnd} />
          </>
        }
        className={className}
        end={
          <div
            aria-hidden={disabled ? true : undefined}
            // Shrinkable, not fixed: in a 320px inspector pane this cluster and
            // the one opposite it are together wider than the row, and a
            // `shrink-0` here would spend the difference on a horizontal
            // scrollbar. The model label truncates instead.
            className={CHAT_COMPOSER_DOCK_END_CLASS}
          >
            {/* An open prompt keeps the button that anchors it, disabled while
              the surface offers no new thread (a rotation is under way). */}
            {(onNewThread !== null || newThreadPrompt !== undefined) && (
              <>
                {/* The anchor wraps the button rather than tracking it, so the
                  button's own click handler stays a plain handler. */}
                <span className="inline-flex" ref={newThreadAnchorRef}>
                  <CapabilityAction
                    action={{ capability: "chat" }}
                    surface="control"
                  >
                    {(capabilityProps) => (
                      <Button
                        aria-label={t("chat.newChat")}
                        disabled={onNewThread === null}
                        disabledReason={t("chat.alreadyInNewChat")}
                        onClick={onNewThread ?? undefined}
                        size="icon-xs"
                        tooltip={t("chat.newChat")}
                        variant="muted"
                        {...capabilityProps}
                      >
                        <NewChatIcon className="size-3.5" />
                      </Button>
                    )}
                  </CapabilityAction>
                </span>
                <Popover
                  onOpenChange={(open) => {
                    if (!open) {
                      newThreadPrompt?.onCancel();
                    }
                  }}
                  open={newThreadPrompt !== undefined}
                >
                  <PopoverPanel
                    align="end"
                    anchor={newThreadAnchorRef}
                    className="w-72"
                    side="top"
                  >
                    {newThreadPrompt?.content}
                  </PopoverPanel>
                </Popover>
              </>
            )}
            {/* Beside the model it qualifies: while the local mock answers,
              the selected model is not the one replying. */}
            <ChatMockModelBadge />
            {models && (
              <ChatComposerChips disabled={disabled} models={models} />
            )}
            {/* The meter renders on every surface: it shows an empty ring
              for a brand-new thread (context null) and fills in once an
              estimate lands. */}
            {renderState.status === "ready" ? (
              <ChatContextMeter
                status="ready"
                usage={renderState.data.context}
              />
            ) : (
              <ChatContextMeter status="pending" />
            )}
          </div>
        }
        start={
          // `icon-xs` toggles keep the whole row visually subordinate to
          // the composer input above it: the status row is quiet chrome
          // (muted text-xs, borderless controls), never a second toolbar.
          <div
            aria-hidden={disabled ? true : undefined}
            className={CHAT_COMPOSER_DOCK_START_CLASS}
            data-slot="chat-composer-dock"
            data-status={props.status}
          >
            {leadingContext}
            {showWebSearch && (
              <span className={cn("inline-flex", placeUnread && "invisible")}>
                <ChatWebSearchToggle
                  disabled={disabled}
                  enabled={webSearchEnabled}
                  size="icon-xs"
                  threadRef={threadRef}
                />
              </span>
            )}
            {/* Wrapper, not the toggle itself: the anchor is registered here so
              the guides slice stays out of the chat feature slice's imports. */}
            <span
              {...guideAnchor(GUIDE_ANCHORS.chatAnonymize, guideAnchorsEnabled)}
              className="inline-flex"
            >
              {/* The preview card says what the shield does and whether it
                is on, so the toggle's own on/off tooltip would repeat it. */}
              <AnonymizationPreviewCard
                enabled={anonymized}
                trigger={
                  <ChatAnonymizedToggle
                    disabled={disabled}
                    enabled={anonymized}
                    onChange={(nextAnonymized) => {
                      setAnonymized(nextAnonymized);
                      if (nextAnonymized) {
                        setChatConsult(threadRef, null);
                      }
                    }}
                    size="icon-xs"
                    tooltip={false}
                  />
                }
              />
            </span>
            {!disabled && <BrowserExtensionChip />}
            {endExtras}
          </div>
        }
      />
    </>
  );
};
