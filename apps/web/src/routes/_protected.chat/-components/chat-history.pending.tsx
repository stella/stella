import type { ReactNode } from "react";

import { ButtonFace, InputFace, SearchFieldFace } from "@stll/ui/control-face";
import { NewChatIcon } from "@stll/ui/icons";
import {
  List,
  ListGroup,
  ListGroupHeader,
  ListGroupTitlePending,
  ListItemSkeleton,
} from "@stll/ui/list-shell";
import { MatterIcon } from "@stll/ui/matter-icon";

import { CollectionToolbarShell } from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

export const ChatHistoryGroup = ({ children }: { children: ReactNode }) => (
  <ListGroup className="md:grid md:grid-cols-[9rem_minmax(0,1fr)] md:items-start">
    {children}
  </ListGroup>
);

/** The matter filter's share of the toolbar row: room for its default words
 *  in every language, wider where the type is larger (below `sm`). */
export const CHAT_HISTORY_MATTER_FIELD_CLASS =
  "w-52 min-w-0 sm:w-48 @xl/collection-toolbar:w-56";

/** The search takes the rest; in the narrowest row the matter filter gives
 *  way before it gets too short to type in. */
export const CHAT_HISTORY_SEARCH_FIELD_CLASS = "min-w-20 flex-1";

/** Placeholder rows while the chats load, about a screen of them. */
const CHAT_HISTORY_ROWS_PENDING = [
  { key: "a" },
  { key: "b" },
  { key: "c" },
  { key: "d" },
  { key: "e" },
  { key: "f" },
] as const;

/**
 * The history's rows while the chats load: a group whose title waits on the
 * data (pinned, today, earlier) over `ListItemSkeleton`s at the rows'
 * geometry (the title, the line naming where the chat came from, the date).
 */
export const ChatHistoryRowsPending = () => (
  <div aria-hidden="true" className="flex flex-col gap-6">
    <ChatHistoryGroup>
      <ListGroupHeader className="md:mt-3">
        <ListGroupTitlePending />
      </ListGroupHeader>
      <List>
        {CHAT_HISTORY_ROWS_PENDING.map((row, index) => (
          <ListItemSkeleton index={index} key={row.key} trailing="text" />
        ))}
      </List>
    </ChatHistoryGroup>
  </div>
);

/** Names the history's toolbar row, in both phases. */
export const CHAT_HISTORY_TOOLBAR_SLOT = "chat-history-toolbar";

type ChatHistoryShellProps = {
  /** The toolbar row: the search field and the matter filter. */
  toolbar: ReactNode;
  /** The lists, or what stands in for them. */
  children: ReactNode;
};

/** The chat history's column in both phases: the toolbar row over the lists. */
export const ChatHistoryShell = ({
  children,
  toolbar,
}: ChatHistoryShellProps) => (
  <div className="flex min-h-0 w-full flex-1 flex-col">
    <div className="mx-auto w-full max-w-4xl px-2 pt-3">{toolbar}</div>
    {children}
  </div>
);

/** The lists' stack inside the scroll, in both phases. */
export const ChatHistoryBody = ({ children }: { children: ReactNode }) => (
  <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-6">
    {children}
  </div>
);

/**
 * The chat history in its pending phase: the toolbar row in its faces over
 * placeholder rows where the chats load (nothing in a placeholder scrolls).
 */
const ChatHistoryPendingView = () => (
  <ChatHistoryShell
    toolbar={
      <CollectionToolbarShell
        edge="space"
        create={
          <ButtonFace size="sm" variant="default">
            <NewChatIcon />
            <span className="hidden @md/collection-toolbar:inline">
              <PendingText barClassName="w-16" id="chat.newChat" />
            </span>
          </ButtonFace>
        }
        search={
          <SearchFieldFace
            className={CHAT_HISTORY_SEARCH_FIELD_CLASS}
            size="sm"
          >
            <span className="sm:hidden">
              <PendingText barClassName="w-12" id="navigation.search" />
            </span>
            <span className="hidden sm:inline">
              <PendingText barClassName="w-16" id="chat.history.search" />
            </span>
          </SearchFieldFace>
        }
        slot={CHAT_HISTORY_TOOLBAR_SLOT}
        view={
          <div className={CHAT_HISTORY_MATTER_FIELD_CLASS}>
            <InputFace
              icon={<MatterIcon className="size-4" variant="all" />}
              size="sm"
            >
              <PendingText
                barClassName="w-20"
                id="inspector.matterPicker.allMatters"
              />
            </InputFace>
          </div>
        }
      />
    }
  >
    <div className="min-h-0 flex-1 overflow-hidden">
      <ChatHistoryBody>
        <ChatHistoryRowsPending />
      </ChatHistoryBody>
    </div>
  </ChatHistoryShell>
);

export const ChatHistoryPending = framePendingView(ChatHistoryPendingView);
