import { panic } from "better-result";
import { Link } from "expo-router";
import { View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { readerAccessOf } from "@stll/api-contract/chat-thread-seat";
import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";
import {
  CHAT_ACTIVE_RUN_STATE,
  CHAT_THREAD_PIN_STATE,
  CHAT_THREAD_READ_STATE,
} from "@stll/api-contract/chat-thread-state";
import type {
  ChatActiveRunState,
  ChatThreadPinState,
  ChatThreadReadState,
} from "@stll/api-contract/chat-thread-state";
import {
  ListItem,
  ListItemContent,
  ListItemMedia,
  ListSurface,
} from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";
import { RunStateMark } from "@stll/ui/run-state-mark";
import { Text } from "@stll/ui/text";

import { ChatThreadSharedBy } from "@/components/chat-thread-person";
import { MatterTile } from "@/components/matter-tile";
import { useLayout, useSelection } from "@/components/selection";
import { SwipeRow } from "@/components/swipe-row";
import type { SwipeAccessibility, SwipeActions } from "@/components/swipe-row";
import { useOptimisticWrite } from "@/components/use-optimistic-write";
import { WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import {
  CheckCheckIcon,
  MailIcon,
  MessageSquareIcon,
  PinIcon,
  PinOffIcon,
} from "@/icons.gen";
import type { InboxThread } from "@/state/chat-runs";
import {
  setChatThreadPinState,
  setChatThreadReadState,
} from "@/state/chat-threads";
import type { ChatThreadSummary } from "@/state/chat-threads";
import { useUiColors } from "@/theme";

/**
 * One thread: its matter's tile, its title, then the matter's name. Today's
 * and yesterday's threads show the time, older ones the date. A thread with an
 * unfinished run shows its mark before the time; the section it heads names the
 * state. A thread with an answer the reader has not read shows a dot
 * before its title. Tapping it opens the thread, beside the list where the
 * window has two columns, which marks it as the one open. Swiping it
 * towards its trailing edge marks it read or unread, as Mail's rows do; the
 * other way pins or unpins it. A thread only an open run names, older than
 * the threads loaded so far, has no marks the list read, so it offers none.
 * A chat a colleague shared with the reader says who shared it.
 */
export const ChatThreadRow = ({
  place,
  row,
  source,
}: {
  place: ListPlace;
  row: InboxThread;
  source: AccessTokenSource;
}) => (
  <ListSurface place={place}>
    <InboxRow row={row} source={source} />
  </ListSurface>
);

const InboxRow = ({
  row,
  source,
}: {
  row: InboxThread;
  source: AccessTokenSource;
}) => {
  switch (row.type) {
    case "listed":
      return (
        <MarkableRow
          day={row.day}
          runState={row.runState}
          source={source}
          thread={row.thread}
        />
      );
    case "run-only":
      return (
        <ThreadPressable
          accessibility={undefined}
          day={row.day}
          menu={undefined}
          runState={row.runState}
          sharedBy={undefined}
          thread={row.thread}
          readState={undefined}
        />
      );
    default:
      row satisfies never;
      return panic("unknown chats list row");
  }
};

type ThreadMenuActions = {
  readonly read: {
    readonly disabled: boolean;
    readonly icon: "envelope.open" | "envelope.badge";
    readonly label: string;
    readonly onPress: () => void;
  };
  readonly pin: {
    readonly disabled: boolean;
    readonly icon: "pin" | "pin.slash";
    readonly label: string;
    readonly onPress: () => void;
  };
};

const MarkableRow = ({
  day,
  runState,
  source,
  thread,
}: {
  day: InboxThread["day"];
  runState: ChatActiveRunState | undefined;
  source: AccessTokenSource;
  thread: ChatThreadSummary;
}) => {
  const t = useTranslations("chat");
  // Each mark holds over the load the thread came from; the list loads
  // again once one saves, and then shows what the server says.
  const read = useOptimisticWrite({
    from: thread,
    kind: "chats",
    reported: thread.readState,
    source,
  });
  const pin = useOptimisticWrite({
    from: thread,
    kind: "chats",
    reported: thread.pinState,
    source,
  });
  const scope = {
    fetch,
    matterId: thread.matterId,
    source,
    threadId: thread.id,
  };
  const nextRead = otherReadState(read.value);
  const nextPin = otherPinState(pin.value);
  const readLabel = t(
    nextRead === CHAT_THREAD_READ_STATE.read ? "markRead" : "markUnread",
  );
  const pinLabel = t(
    nextPin === CHAT_THREAD_PIN_STATE.pinned ? "pin" : "unpin",
  );
  const toggleRead = () => {
    read.write(
      nextRead,
      async () =>
        await setChatThreadReadState({ ...scope, readState: nextRead }),
    );
  };
  const togglePin = () => {
    pin.write(
      nextPin,
      async () => await setChatThreadPinState({ ...scope, pinState: nextPin }),
    );
  };
  const actions: SwipeActions = {
    leading: read.saving
      ? null
      : {
          icon:
            nextRead === CHAT_THREAD_READ_STATE.read
              ? CheckCheckIcon
              : MailIcon,
          label: readLabel,
          name: "changeReadState",
          run: toggleRead,
        },
    trailing: pin.saving
      ? null
      : {
          icon: nextPin === CHAT_THREAD_PIN_STATE.pinned ? PinIcon : PinOffIcon,
          label: pinLabel,
          name: "changePinState",
          run: togglePin,
        },
  };
  const menu: ThreadMenuActions = {
    read: {
      disabled: read.saving,
      icon:
        nextRead === CHAT_THREAD_READ_STATE.read
          ? "envelope.open"
          : "envelope.badge",
      label: readLabel,
      onPress: toggleRead,
    },
    pin: {
      disabled: pin.saving,
      icon: nextPin === CHAT_THREAD_PIN_STATE.pinned ? "pin" : "pin.slash",
      label: pinLabel,
      onPress: togglePin,
    },
  };

  return (
    <SwipeRow actions={actions}>
      {(accessibility) => (
        <ThreadPressable
          accessibility={accessibility}
          day={day}
          menu={menu}
          runState={runState}
          sharedBy={readerAccessOf(thread.access)?.owner}
          thread={thread}
          readState={read.value}
        >
          {/* A mark that did not save shows the state from before it again,
              so the other state is the one the reader tried. */}
          <WriteFailureNotice
            failure={read.failure}
            message={t(
              nextRead === CHAT_THREAD_READ_STATE.read
                ? "markReadFailed"
                : "markUnreadFailed",
            )}
          />
          <WriteFailureNotice
            failure={pin.failure}
            message={t(
              nextPin === CHAT_THREAD_PIN_STATE.pinned
                ? "pinFailed"
                : "unpinFailed",
            )}
          />
        </ThreadPressable>
      )}
    </SwipeRow>
  );
};

const otherReadState = (state: ChatThreadReadState): ChatThreadReadState => {
  switch (state) {
    case CHAT_THREAD_READ_STATE.read:
      return CHAT_THREAD_READ_STATE.unread;
    case CHAT_THREAD_READ_STATE.unread:
      return CHAT_THREAD_READ_STATE.read;
    default:
      state satisfies never;
      return panic("unknown chat read state");
  }
};

const otherPinState = (state: ChatThreadPinState): ChatThreadPinState => {
  switch (state) {
    case CHAT_THREAD_PIN_STATE.pinned:
      return CHAT_THREAD_PIN_STATE.unpinned;
    case CHAT_THREAD_PIN_STATE.unpinned:
      return CHAT_THREAD_PIN_STATE.pinned;
    default:
      state satisfies never;
      return panic("unknown chat pin state");
  }
};

const ThreadPressable = ({
  accessibility,
  children,
  day,
  menu,
  runState,
  sharedBy,
  thread,
  readState,
}: React.PropsWithChildren<{
  /** What the swipe offers a screen reader, when the row swipes. */
  accessibility: SwipeAccessibility | undefined;
  /** The day heading the thread's last activity falls under. */
  day: InboxThread["day"];
  /** Context menu actions for listed rows; absent for run-only rows. */
  menu: ThreadMenuActions | undefined;
  runState: ChatActiveRunState | undefined;
  /** Who shared the chat with the reader; absent for one of their own. */
  sharedBy: ChatThreadPerson | undefined;
  thread: InboxThread["thread"];
  /** How the reader marked the thread; unknown for one the list did not read. */
  readState: ChatThreadReadState | undefined;
}>) => {
  const ui = useUiColors();
  const unread = readState === CHAT_THREAD_READ_STATE.unread;
  const format = useFormatter();
  const t = useTranslations("chat");
  const updatedAt = new Date(thread.updatedAt);
  const when =
    day === "today" || day === "yesterday"
      ? format.dateTime(updatedAt, { hour: "numeric", minute: "2-digit" })
      : format.dateTime(updatedAt, { day: "numeric", month: "short" });
  const title = thread.title.trim() === "" ? t("untitled") : thread.title;
  const waits = runState === CHAT_ACTIVE_RUN_STATE.needsYou;
  // The group's heading already says that its chats wait for the reader.
  const mark = waits ? undefined : runState;
  const said = [waits && t("sections.needsYou"), unread && t("unread")]
    .filter((state) => state !== false)
    .join(", ");
  const layout = useLayout();
  const selection = useSelection();
  const open = layout.usesSplitView && selection.thread?.threadId === thread.id;

  return (
    <Link
      asChild
      href={{
        pathname: "/thread/[threadId]",
        params: {
          threadId: thread.id,
          title,
          ...(thread.matterId === undefined
            ? {}
            : { matterId: thread.matterId }),
        },
      }}
      onPress={(event) => {
        if (layout.usesSplitView) {
          event.preventDefault();
          selection.select("thread", {
            matterId: thread.matterId,
            threadId: thread.id,
            title,
          });
        }
      }}
    >
      <Link.Trigger>
        <ListItem
          {...accessibility}
          // Selected, the ghost row holds the accent fill while the thread is open.
          accessibilityState={{ selected: open }}
          // Said after the title, so neither the dot nor the group's heading
          // is the only sign of it.
          accessibilityValue={said === "" ? undefined : { text: said }}
          media={
            thread.matterName === undefined || thread.matterId === undefined ? (
              <ListItemMedia>
                <MessageSquareIcon color={ui.mutedForeground} size={16} />
              </ListItemMedia>
            ) : (
              <MatterTile
                matter={{
                  id: thread.matterId,
                  color: thread.matterColor,
                  name: thread.matterName,
                }}
              />
            )
          }
        >
          <ListItemContent
            description={thread.matterName}
            title={
              <View className="flex-row items-center gap-1.5">
                {unread ? (
                  <View className="bg-info size-2 rounded-full" />
                ) : null}
                <View className="flex-1">
                  <Text numberOfLines={2} variant="rowTitle">
                    {title}
                  </Text>
                </View>
              </View>
            }
            trailing={
              <View className="flex-row items-center gap-1.5">
                {mark === undefined ? null : <RunStateMark state={mark} />}
                <Text variant="caption">{when}</Text>
              </View>
            }
          >
            {sharedBy === undefined ? null : (
              <ChatThreadSharedBy owner={sharedBy} />
            )}
            {children}
          </ListItemContent>
        </ListItem>
      </Link.Trigger>
      {menu === undefined ? null : (
        <Link.Menu>
          <Link.MenuAction
            disabled={menu.read.disabled}
            icon={menu.read.icon}
            onPress={menu.read.onPress}
          >
            {menu.read.label}
          </Link.MenuAction>
          <Link.MenuAction
            disabled={menu.pin.disabled}
            icon={menu.pin.icon}
            onPress={menu.pin.onPress}
          >
            {menu.pin.label}
          </Link.MenuAction>
        </Link.Menu>
      )}
    </Link>
  );
};
