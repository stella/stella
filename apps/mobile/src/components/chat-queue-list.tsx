import { Suspense, use, useRef, useState, useTransition } from "react";

import { panic, Result } from "better-result";
import { AccessibilityInfo, Alert, I18nManager, View } from "react-native";
import { useTranslations } from "use-intl";

import type { ChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { QUEUED_MESSAGE_FILES_ON_REMOVE } from "@stll/api-contract/chat-queue";
import type { QueuedMessageRights } from "@stll/api-contract/chat-thread-seat";
import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";

import { useChanged, useRevisedLoad } from "@/components/changes";
import { ChatThreadPersonLine } from "@/components/chat-thread-person";
import { REORDER_ROW_INSET, ReorderHandle } from "@/components/reorder-handle";
import { useSharedChatRefusalText } from "@/components/shared-chat-refusal";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { needsConsent } from "@/state/api-request";
import type { ApiError, Load } from "@/state/api-request";
import {
  type ChatQueue,
  chatQueueHoldNotice,
  type ChatQueueItem,
  holdChatQueue,
  moveQueuedChatMessage,
  queuedMessageNotice,
  queuedMessageText,
  readChatQueue,
  readQueuedChatMessage,
  removeQueuedChatMessage,
  sendQueuedChatMessageNow,
  steerableQueuedText,
} from "@/state/chat-queue";
import { sharedChatRefusalOf } from "@/state/chat-thread-shares";
import {
  QUEUE_GAP,
  queueDropIndex,
  queueMoveBefore,
} from "@/state/queue-order";
import { rowShift } from "@/state/reorder";

/** What the thread is doing, as Send now on a queued message reads it. */
export type QueueThreadState =
  /** No turn answers or waits: the server sends the message next. */
  | "idle"
  /** A turn answers that takes messages mid-turn: it is handed the message. */
  | "steerable"
  /** A turn answers that takes none: it is stopped, the message goes next. */
  | "working"
  /** A turn waits on the person: ending it needs a confirmation. */
  | "waiting";

type ChatQueueListProps = {
  /** Hears which of the member's own messages the server holds queued. */
  readonly commands: ChatCommandLedger;
  readonly source: AccessTokenSource;
  readonly threadId: string;
  readonly thread: QueueThreadState;
  /** Hands queued message `id` whole to the turn; false when not taken. */
  readonly steerQueued: (queued: {
    readonly id: string;
    readonly revision: number;
    readonly text: string;
  }) => Promise<boolean>;
  /** Puts a queued message's text back into the composer, to edit. */
  readonly onEdit: (text: string) => void;
  /**
   * The server sent a queued message as a turn of its own while this phone
   * ran none: the thread is read again, so that turn is followed.
   */
  readonly onSentByServer: () => void;
  /** What the member may do with a message, by who queued it. */
  readonly rightsOf: (senderUserId: string) => QueuedMessageRights;
  /**
   * In a shared chat, who queued a message, when the phone knows; absent in
   * a chat no one else reads, where every message is the member's own.
   */
  readonly senderOf?:
    ((senderUserId: string) => ChatThreadPerson | undefined) | undefined;
};

/**
 * The messages a thread keeps queued on the server, above the composer,
 * with the web's actions: Send now, Edit, Move, Remove, and the queue's
 * pause or the reason it waits.
 */
export const ChatQueueList = (props: ChatQueueListProps) => {
  const { commands, source, threadId } = props;
  const [load] = useRevisedLoad(
    async (): Promise<Load<ChatQueue>> => ({
      loadedAt: epochMilliseconds(),
      result: await readChatQueue({ commands, fetch, source, threadId }),
    }),
    ["chatQueues"],
  );
  return (
    <Suspense fallback={null}>
      <LoadedQueue {...props} load={load} />
    </Suspense>
  );
};

/**
 * Whether queued message `id` is in the queue read now. A failed read
 * answers false: the message stays counted as the phone's own hand-off.
 */
const stillQueued = async (
  request: Parameters<typeof readChatQueue>[0],
  id: string,
): Promise<boolean> => {
  const queue = await readChatQueue(request);
  return Result.isOk(queue) && queue.value.items.some((item) => item.id === id);
};

/**
 * What a running turn is handed for `item`: its text read whole (the queue
 * shows only its beginning) at the revision read, or null when it is sent
 * next instead. Only at the revision the queue's read showed: an edit since
 * may have changed `sendMode`, which says whether it may go as typed.
 */
const steerableRead = async (
  request: Omit<Parameters<typeof readChatQueue>[0], "commands">,
  item: ChatQueueItem,
): Promise<{ readonly revision: number; readonly text: string } | null> => {
  const whole = await readQueuedChatMessage({ ...request, messageId: item.id });
  if (Result.isError(whole) || whole.value.revision !== item.revision) {
    return null;
  }
  const text = steerableQueuedText({
    parts: whole.value.message.parts,
    sendMode: item.sendMode,
  });
  return text === null ? null : { revision: whole.value.revision, text };
};

const LoadedQueue = ({
  commands,
  load,
  onEdit,
  onSentByServer,
  rightsOf,
  senderOf,
  source,
  steerQueued,
  thread,
  threadId,
}: ChatQueueListProps & { readonly load: Promise<Load<ChatQueue>> }) => {
  const t = useTranslations("chat.queue");
  const tLoads = useTranslations("loads");
  const refusalText = useSharedChatRefusalText();
  const { end } = useSession();
  const changed = useChanged();
  const { result } = use(load);
  const queue = Result.isOk(result) ? result.value : null;
  const ids = queue === null ? "" : queue.items.map(({ id }) => id).join(" ");

  // Keep the grips busy until the read started by the write commits.
  const [saving, startMove] = useTransition();
  const requested = useRef<{ id: string; to: number } | null>(null);
  useExternalSyncEffect(() => {
    const moved = requested.current;
    if (saving || !moved) {
      return;
    }
    requested.current = null;
    if (queue?.items[moved.to]?.id === moved.id) {
      AccessibilityInfo.announceForAccessibility(
        `${t("actions")} ${String(moved.to + 1)} / ${String(queue.items.length)}`,
      );
    }
  }, [saving, queue, t]);
  // Every message seen queued, and those this phone took out of the queue
  // itself: one that leaves otherwise was sent by the server.
  const seen = useRef(new Set<string>());
  const removedHere = useRef(new Set<string>());
  const sentByServer = useLatestCallback(onSentByServer);
  const idle = thread === "idle";
  // What the thread does when a Send now that was not taken goes on.
  const threadNow = useRef(thread);
  useExternalSyncEffect(() => {
    threadNow.current = thread;
  }, [thread]);
  // The message whose actions are shown, under it.
  const [opened, setOpened] = useState<string | null>(null);
  useExternalSyncEffect(() => {
    if (queue === null) {
      return;
    }
    const queued = new Set(ids === "" ? [] : ids.split(" "));
    const left = [...seen.current].filter((id) => !queued.has(id));
    for (const id of queued) {
      seen.current.add(id);
    }
    if (!idle) {
      return;
    }
    for (const id of left) {
      seen.current.delete(id);
    }
    if (left.some((id) => !removedHere.current.has(id))) {
      sentByServer();
    }
  }, [ids, idle, queue, sentByServer]);

  if (result.isErr()) {
    if (result.error._tag === "SignedOutError") {
      end(source);
    }
    return null;
  }
  if (queue === null || queue.items.length === 0) {
    return null;
  }

  const request = { fetch, source, threadId };
  /** Runs a write on the queue, then reads it again; false when it failed. */
  const write = async (
    run: () => Promise<Result<unknown, ApiError>>,
  ): Promise<boolean> => {
    const written = await run();
    changed("chatQueues");
    if (Result.isError(written)) {
      const { error } = written;
      if (error._tag === "SignedOutError") {
        end(source);
        return false;
      }
      const status =
        error._tag === "ApiRequestError" ? error.status : undefined;
      const shared = sharedChatRefusalOf(error);
      if (shared !== null) {
        Alert.alert(refusalText(shared));
      } else if (needsConsent(error)) {
        Alert.alert(tLoads("consent"));
      } else if (status === 404 || status === 409) {
        // Sent, removed or edited elsewhere since this phone read it.
        Alert.alert(t("noLongerQueued"));
      } else {
        Alert.alert(
          status === undefined
            ? tLoads("offline")
            : tLoads("refused", { status }),
        );
      }
      return false;
    }
    return true;
  };

  const sendNext = (item: ChatQueueItem) => {
    void write(
      async () =>
        await sendQueuedChatMessageNow({ ...request, messageId: item.id }),
    );
  };

  /** Send now over a turn that waits on the person ends it: asked first. */
  const confirmSendNext = (item: ChatQueueItem) => {
    Alert.alert(t("replaceTitle"), t("replaceDescription"), [
      { style: "cancel", text: t("cancel") },
      {
        onPress: () => {
          sendNext(item);
        },
        style: "destructive",
        text: t("sendNow"),
      },
    ]);
  };

  const sendNow = (item: ChatQueueItem) => {
    switch (thread) {
      case "waiting":
        confirmSendNext(item);
        return;
      case "steerable":
        void (async () => {
          const handed = await steerableRead(request, item);
          removedHere.current.add(item.id);
          const steered =
            handed !== null && (await steerQueued({ id: item.id, ...handed }));
          if (steered) {
            // Taken: the server removed it at the revision the turn was
            // handed. One edited since stays queued, and when the server
            // later sends it, that is a turn this phone did not start.
            if (await stillQueued({ ...request, commands }, item.id)) {
              removedHere.current.delete(item.id);
            }
            changed("chatQueues");
            return;
          }
          removedHere.current.delete(item.id);
          // Not taken: the turn may wait on the person by now.
          if (threadNow.current === "waiting") {
            confirmSendNext(item);
            return;
          }
          sendNext(item);
        })();
        return;
      case "idle":
      case "working":
        sendNext(item);
        return;
      default:
        thread satisfies never;
        panic("Unhandled queue thread state");
    }
  };

  const edit = (item: ChatQueueItem) => {
    void (async () => {
      const whole = await readQueuedChatMessage({
        ...request,
        messageId: item.id,
      });
      if (Result.isError(whole)) {
        // The failed read is said as a failed write is.
        await write(async () => await Promise.resolve(whole));
        return;
      }
      const text = queuedMessageText(whole.value.message.parts);
      if (text === null) {
        return;
      }
      removedHere.current.add(item.id);
      // Removed at the revision read: one edited elsewhere since stays.
      // Edit is offered for text only, so no stored file is left behind.
      const removed = await write(
        async () =>
          await removeQueuedChatMessage({
            ...request,
            files: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
            messageId: item.id,
            revision: whole.value.revision,
          }),
      );
      if (removed) {
        onEdit(text);
      } else {
        removedHere.current.delete(item.id);
      }
    })();
  };

  const remove = (item: ChatQueueItem) => {
    removedHere.current.add(item.id);
    void (async () => {
      const removed = await write(
        async () =>
          await removeQueuedChatMessage({
            ...request,
            files: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
            messageId: item.id,
            revision: item.revision,
          }),
      );
      if (!removed) {
        removedHere.current.delete(item.id);
      }
    })();
  };

  const move = (from: number, to: number) => {
    const item = queue.items[from];
    if (saving || from === to || !item || !rightsOf(item.senderUserId).move) {
      return;
    }
    const beforeId = queueMoveBefore(queue.items, from, to);
    startMove(async () => {
      const saved = await write(
        async () =>
          await moveQueuedChatMessage({
            ...request,
            beforeId,
            messageId: item.id,
          }),
      );
      if (saved) {
        requested.current = { id: item.id, to };
      }
    });
  };
  const { hold } = queue;
  return (
    <View className="gap-1 px-4 pb-1">
      <View className="flex-row items-center gap-2">
        <Text
          accessibilityLiveRegion="polite"
          className="flex-1"
          variant="caption"
        >
          {hold === null
            ? t("notice")
            : t(
                chatQueueHoldNotice({
                  hold,
                  items: queue.items,
                  maySend: (senderUserId) => rightsOf(senderUserId).sendNow,
                }),
              )}
        </Text>
        <Button
          onPress={() => {
            void write(
              async () =>
                await holdChatQueue({
                  ...request,
                  hold: hold === null ? "pause" : "resume",
                }),
            );
          }}
          size="sm"
          variant="ghost"
        >
          {hold === null ? t("pause") : t("resume")}
        </Button>
      </View>
      <QueueRows
        key={ids}
        queue={queue}
        saving={saving}
        move={move}
        rightsOf={rightsOf}
        senderOf={senderOf}
        on={{ edit, remove, sendNow }}
        opened={opened}
        toggle={(id) => setOpened((shown) => (shown === id ? null : id))}
      />
    </View>
  );
};

/** Row measurements and a drag belong to one queue order. Changing that
 * order remounts this group, cancelling any gesture on the old rows. */
const QueueRows = ({
  queue,
  saving,
  move,
  rightsOf,
  senderOf,
  on,
  opened,
  toggle,
}: {
  queue: ChatQueue;
  saving: boolean;
  move: (from: number, to: number) => void;
  rightsOf: ChatQueueListProps["rightsOf"];
  senderOf: ChatQueueListProps["senderOf"];
  on: QueueItemActions;
  opened: string | null;
  toggle: (id: string) => void;
}) => {
  const t = useTranslations("chat.queue");
  const heights = useRef(new Map<string, number>());
  const [drag, setDrag] = useState<{
    from: number;
    height: number;
    dy: number;
    to: number;
  } | null>(null);
  const target = useRef<number | null>(null);
  return queue.items.map((item, index) => {
    const rights = rightsOf(item.senderUserId);
    const dragged = drag?.from === index;
    const handle =
      rights.move && queue.items.length > 1 ? (
        <ReorderHandle
          disabled={saving}
          index={index}
          count={queue.items.length}
          title={item.preview.trim() || t("actions")}
          label={`${t("actions")} ${String(index + 1)}`}
          up={t("moveUp")}
          down={t("moveDown")}
          onMove={move}
          onDragBegin={() => {
            target.current = index;
          }}
          onDragMove={(dy) => {
            const to = queueDropIndex(queue.items, heights.current, index, dy);
            target.current = to;
            setDrag({
              from: index,
              to,
              dy,
              height: (heights.current.get(item.id) ?? 0) + QUEUE_GAP,
            });
          }}
          onDragEnd={(cancelled) => {
            setDrag(null);
            if (!cancelled && target.current !== null) {
              move(index, target.current);
            }
            target.current = null;
          }}
        />
      ) : null;
    return (
      <View
        key={item.id}
        onLayout={({ nativeEvent }) => {
          heights.current.set(item.id, nativeEvent.layout.height);
        }}
        style={
          drag === null
            ? undefined
            : {
                zIndex: dragged ? 1 : 0,
                transform: [
                  {
                    translateY: dragged
                      ? drag.dy
                      : rowShift({
                          drag,
                          index,
                          rowHeight: drag.height,
                        }),
                  },
                ],
              }
        }
      >
        <QueueItemRow
          handle={handle}
          item={item}
          notice={queuedMessageNotice({
            hold: queue.hold,
            item,
            maySend: rights.sendNow,
          })}
          on={on}
          rights={rights}
          sender={senderOf?.(item.senderUserId)}
          onPress={() => {
            toggle(item.id);
          }}
          opened={opened === item.id}
        />
      </View>
    );
  });
};

type QueueItemActions = {
  readonly edit: (item: ChatQueueItem) => void;
  readonly remove: (item: ChatQueueItem) => void;
  readonly sendNow: (item: ChatQueueItem) => void;
};

/**
 * A queued message; tapped, the web's actions on it open
 * under it as buttons (a system alert holds three on Android). In a shared
 * chat it names who queued it and offers only what `rights` allow.
 */
const QueueItemRow = ({
  handle,
  item,
  notice,
  on,
  onPress,
  opened,
  rights,
  sender,
}: {
  readonly handle: React.ReactElement | null;
  readonly item: ChatQueueItem;
  readonly notice: ReturnType<typeof queuedMessageNotice>;
  readonly on: QueueItemActions;
  readonly onPress: () => void;
  readonly opened: boolean;
  readonly rights: QueuedMessageRights;
  readonly sender: ChatThreadPerson | undefined;
}) => {
  const t = useTranslations("chat.queue");
  const actions = [
    ...(rights.sendNow
      ? [
          {
            label: t("sendNow"),
            run: () => {
              on.sendNow(item);
            },
          },
        ]
      : []),
    // Only a message of text goes back into the phone's composer.
    ...(rights.edit && item.attachmentCount === 0
      ? [
          {
            label: t("edit"),
            run: () => {
              on.edit(item);
            },
          },
        ]
      : []),
  ];
  // A colleague's message the member may not touch only shows it waits.
  const actionable = actions.length > 0 || rights.remove;
  return (
    <View
      className="flex-row items-center"
      style={handle !== null ? REORDER_ROW_INSET : undefined}
    >
      {handle}
      <View className="border-border bg-card min-w-0 flex-1 rounded-xl border px-3 py-2">
        <Button
          accessibilityHint={actionable ? t("actions") : undefined}
          accessibilityState={actionable ? { expanded: opened } : undefined}
          className="active:opacity-70"
          disabled={!actionable}
          onPress={onPress}
          variant="plain"
        >
          {sender === undefined ? null : (
            <ChatThreadPersonLine person={sender} />
          )}
          <Text
            numberOfLines={2}
            style={{
              textAlign: I18nManager.isRTL ? "right" : "left",
              writingDirection: "auto",
            }}
            variant="body"
          >
            {item.preview}
          </Text>
          {item.attachmentCount === 0 ? null : (
            <Text variant="caption">
              {t("attachments", { count: item.attachmentCount })}
            </Text>
          )}
          {notice === null ? null : <Text variant="error">{t(notice)}</Text>}
        </Button>
        {opened && actionable ? (
          <View
            accessibilityLabel={t("actions")}
            className="flex-row flex-wrap gap-1 pt-2"
          >
            {actions.map(({ label, run }) => (
              <Button
                key={label}
                onPress={() => {
                  onPress();
                  run();
                }}
                size="sm"
                variant="outline"
              >
                {label}
              </Button>
            ))}
            {rights.remove ? (
              <Button
                onPress={() => {
                  onPress();
                  on.remove(item);
                }}
                size="sm"
                variant="destructive"
              >
                {t("remove")}
              </Button>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
};
