import type { ReactNode } from "react";

import { InputFace, SearchFieldFace } from "@stll/ui/control-face";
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

/** The matter filter's share of the toolbar row. */
export const CHAT_HISTORY_MATTER_FIELD_CLASS = "w-36 min-w-0 sm:w-56";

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
    <ListGroup>
      <ListGroupHeader>
        <ListGroupTitlePending />
      </ListGroupHeader>
      <List>
        {CHAT_HISTORY_ROWS_PENDING.map((row, index) => (
          <ListItemSkeleton index={index} key={row.key} trailing="text" />
        ))}
      </List>
    </ListGroup>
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
    {toolbar}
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
        create={null}
        search={
          <SearchFieldFace
            // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
            className="min-w-0 flex-1 sm:w-64 sm:max-w-[40%] sm:flex-none"
            size="sm"
          >
            <PendingText barClassName="w-16" id="chat.history.search" />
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
