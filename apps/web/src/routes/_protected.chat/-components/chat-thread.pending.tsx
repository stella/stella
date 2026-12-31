import type { DragEvent, ReactNode } from "react";

import { useParams, useSearch } from "@tanstack/react-router";

import { ButtonFace } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import {
  HistoryIcon,
  MoveToSideIcon,
  NewChatIcon,
  UserPlusIcon,
} from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { ConversationPending } from "@/components/ai-elements/conversation.pending";
import { ChatMessageSkeleton } from "@/components/ai-elements/message.pending";
import { ChatComposerDockPending } from "@/components/chat/chat-composer-dock.pending";
import { ChatMatterPickerPending } from "@/components/chat/chat-matter-picker.pending";
import {
  CHAT_COMPOSER_COLUMN_CLASS_NAME,
  CHAT_THREAD_CONVERSATION_CLASS,
  CHAT_TRANSCRIPT_COLUMN_CLASS_NAME,
} from "@/components/chat/chat-reading-column";
import { ChatComposerPending } from "@/components/chat/composer-row.pending";
import { PendingText } from "@/components/pending-text";
import { isUnsentChat } from "@/features/chat/unsent-chat-ids.logic";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { framePendingView } from "@/routes/-pending-view.logic";

export const CHAT_THREAD_TRANSCRIPT_CLASS = cn(
  CHAT_TRANSCRIPT_COLUMN_CLASS_NAME,
  "gap-9 pt-3 pb-4 [--answer-gap-credit:--spacing(9)] @min-[920px]:[--chat-wide-block-measure:min(var(--container-5xl),calc(100cqw_-_9rem))] @min-[1140px]:[--chat-wide-block-measure:calc(100cqw_-_23rem)] @min-[1260px]:[--chat-wide-block-measure:min(var(--container-5xl),calc(100cqw_-_30rem))]",
);

/** The header's "move to side" control, which narrow screens leave out. */
export const CHAT_THREAD_MOVE_TO_SIDE_CLASS = "hidden md:inline-flex";

/**
 * The label of the labelled "new chat" header button: read aloud on narrow
 * screens, shown on wide.
 */
export const CHAT_THREAD_NEW_CHAT_LABEL_CLASS =
  "sr-only md:not-sr-only md:text-sm";

type ChatThreadShellProps = {
  start?: ReactNode;
  /** The page's header actions (`ChromeHeaderActions`), in the app's top bar. */
  headerActions: ReactNode;
  /** A notice above the transcript (the thread this one was forked from). */
  banner?: ReactNode;
  /** The transcript itself. */
  transcript: ReactNode;
  /** Layers over the transcript (announcer, anonymization). */
  overlays?: ReactNode;
  /** Above the composer in its block: follow-up chips, notices. */
  aboveComposer?: ReactNode;
  /** The composer and its status row. */
  composer: ReactNode;
  /**
   * The composer's file drop, widened to the whole pane: a file let go over
   * the transcript attaches like one let go over the composer, instead of
   * missing the composer's small box and falling through to the browser.
   */
  fileDrop?:
    | {
        onDragOver: (event: DragEvent) => void;
        onDrop: (event: DragEvent) => void;
      }
    | undefined;
};

export const ChatThreadShell = ({
  start = null,
  aboveComposer,
  banner,
  composer,
  fileDrop,
  headerActions,
  overlays,
  transcript,
}: ChatThreadShellProps) => (
  <div className="relative flex w-full flex-1 flex-col overflow-hidden">
    {headerActions}
    {banner}
    <div
      className="group/chat-surface relative flex min-h-0 flex-1 flex-col"
      data-composer-host=""
      onDragOver={fileDrop?.onDragOver}
      onDrop={
        fileDrop === undefined
          ? undefined
          : (event) => {
              // The composer box takes its own drops and cancels them; the
              // event still bubbles here and must not attach twice.
              if (event.defaultPrevented) {
                return;
              }
              fileDrop.onDrop(event);
            }
      }
    >
      {start === null && transcript}
      {overlays}
      <div
        className={cn(
          CHAT_COMPOSER_COLUMN_CLASS_NAME,
          "bg-background relative shrink-0",
          // The transcript follows the greeting. An auto margin would push
          // the greeting to the bottom until the transcript reaches the DOM.
          start !== null && "pt-6",
        )}
      >
        {start}
        {aboveComposer}
        <div className="relative isolate p-2 max-md:pb-1" data-composer-tray="">
          {composer}
        </div>
      </div>
      {start !== null && transcript}
    </div>
  </div>
);

/** The header actions while the thread loads, in their unavailable faces. */
const ChatThreadHeaderActionsPending = () => (
  <ChromeHeaderActions>
    <ButtonFace
      className={CHAT_THREAD_MOVE_TO_SIDE_CLASS}
      size="icon-sm"
      variant="ghost"
    >
      <DirectionalIcon className="size-4" icon={MoveToSideIcon} />
    </ButtonFace>
    <ButtonFace size="icon-sm" variant="ghost">
      <HistoryIcon className="size-4" />
    </ButtonFace>
    <ButtonFace size="icon-sm" variant="ghost">
      <UserPlusIcon className="size-4" />
    </ButtonFace>
    <ButtonFace size="sm" variant="ghost">
      <NewChatIcon />
      <span className={CHAT_THREAD_NEW_CHAT_LABEL_CLASS}>
        <PendingText barClassName="w-14" id="chat.newChat" />
      </span>
    </ButtonFace>
  </ChromeHeaderActions>
);

/** An empty chat's greeting, over its composer. */
export const ChatThreadGreeting = ({ title }: { title: ReactNode }) => (
  <div className="px-2 pt-6 pb-3 md:pt-28">
    <Heading level={1} variant="display">
      {title}
    </Heading>
  </div>
);

/**
 * Whether the chat on its way has no messages yet: the address that starts
 * one, or a chat this browser named and never sent to. It opens on the
 * greeting, with the composer under it; any other chat opens on its
 * conversation, with the composer at the foot.
 */
const useOpensEmpty = (): boolean => {
  const threadId = useParams({
    strict: false,
    select: (params) => params.threadId,
  });
  const isLinkedSkill = useSearch({
    strict: false,
    select: (search) => search.skill !== undefined,
  });
  if (isLinkedSkill) {
    return false;
  }
  return threadId === undefined || isUnsentChat(threadId);
};

/** Placeholder turns: a question and its answer, twice. */
const CHAT_THREAD_TURNS_PENDING = [
  { key: "a", from: "user" },
  { key: "b", from: "assistant" },
  { key: "c", from: "user" },
  { key: "d", from: "assistant" },
] as const;

/**
 * The chat thread in its pending phase: the header actions and the composer
 * in their faces (the (+) menu, send, the matter picker, the toggles and the
 * meter, at their places), and placeholder turns where the transcript loads.
 */
const ChatThreadPendingView = () => {
  const opensEmpty = useOpensEmpty();
  return (
    <ChatThreadShell
      start={
        opensEmpty ? (
          <ChatThreadGreeting
            title={<PendingText barClassName="w-56" id="chat.threadGreeting" />}
          />
        ) : null
      }
      composer={
        <ChatComposerPending
          dock={
            <ChatComposerDockPending
              leadingContext={<ChatMatterPickerPending />}
            />
          }
          placeholder={
            <PendingText barClassName="w-40" id="chat.threadPlaceholder" />
          }
        />
      }
      headerActions={<ChatThreadHeaderActionsPending />}
      transcript={
        <ConversationPending
          className={CHAT_THREAD_CONVERSATION_CLASS}
          contentClassName={CHAT_THREAD_TRANSCRIPT_CLASS}
        >
          {!opensEmpty &&
            CHAT_THREAD_TURNS_PENDING.map((turn) => (
              <ChatMessageSkeleton from={turn.from} key={turn.key} />
            ))}
        </ConversationPending>
      }
    />
  );
};

export const ChatThreadPending = framePendingView(ChatThreadPendingView);
